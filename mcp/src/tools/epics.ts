import {
  boardEpicProgress,
  EPIC_STATUSES,
  formatEpicIssueKey,
  LIMITS,
  parseEpicIssueKey,
} from "@janosik/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { linkTarget, parseBoardReference } from "../board-reference.js";
import type { BatchCommandItem, JanosikClient } from "../client.js";
import {
  batchCommandFields,
  commandFields,
  errorResult,
  respond,
  textOnly,
} from "../format.js";
import { ApiError, isMissingReadRoute, NoChangeError } from "../errors.js";
import { newId, stableCommandId, stableId } from "../ids.js";
import {
  approvalIdSchema,
  boardIdSchema,
  commandIdSchema,
  documentOutputPathSchema,
  expectedVersionSchema,
  idSchema,
  responseFormatSchema,
} from "../schemas.js";
import {
  DESTRUCTIVE,
  WRITE,
  defineTool,
  documentAnnotations,
  respondDocument,
  type DocumentOutputOptions,
} from "./helpers.js";

const titleSchema = z.string().trim().min(1).max(LIMITS.epicTitle);
const descriptionSchema = z.string().max(LIMITS.epicDescription);
const dateSchema = z.union([
  z.string().date(),
  z.string().datetime({ offset: true }),
  z.number().int().min(-8.64e15).max(8.64e15),
]);

function date(value: z.infer<typeof dateSchema>): number {
  return typeof value === "string" ? Date.parse(value) : value;
}

function epicPath(
  appBase: string,
  boardId: string,
  epicId: string,
  issueKey?: string,
) {
  const selector = issueKey
    ? `epicKey=${encodeURIComponent(issueKey)}`
    : `epic=${encodeURIComponent(epicId)}`;
  return `${appBase}/board/${encodeURIComponent(boardId)}?${selector}`;
}

function missingEpic() {
  return errorResult(
    "This epic was not found on the accessible board(s). Check its ID or board link.",
    {
      ok: false,
      code: "not_found",
      retryable: false,
      resource: "epic",
    },
  );
}

export function registerEpicTools(
  server: McpServer,
  client: JanosikClient,
  output: DocumentOutputOptions & { appBase: string },
) {
  defineTool(
    server,
    "janosik_get_epic",
    {
      title: "Read a Janosik epic",
      description:
        "Read one epic by board and ID, by short key or by an existing board link. Use janosik_get_board with epicId and a page limit to read its cards.",
      inputSchema: {
        boardId: boardIdSchema.optional().describe("Scope to a known board."),
        epicId: idSchema
          .optional()
          .describe("Exact epic ID on the specified board."),
        epicKey: idSchema
          .optional()
          .describe(
            "Short key such as EP-8. Keys can repeat on different boards.",
          ),
        link: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Board link with epicKey or epic, including an /app installation.",
          ),
        outputPath: documentOutputPathSchema,
        response_format: responseFormatSchema,
      },
      annotations: documentAnnotations(output),
    },
    async (args) => {
      const reference = parseBoardReference(args.link);
      const target =
        reference && linkTarget(reference.params, "epic", "epicKey");
      if (
        args.link !== undefined &&
        (!reference ||
          !target ||
          args.epicId !== undefined ||
          args.epicKey !== undefined)
      ) {
        return errorResult(
          "Use either a link that identifies one epic, or the epic ID/short key.",
        );
      }
      if (reference && args.boardId && args.boardId !== reference.boardId) {
        return errorResult(
          "The link and boardId must refer to the same board.",
        );
      }
      let boardId = reference?.boardId ?? args.boardId;
      let epicId = target?.id ?? args.epicId;
      const key = target?.issueKey ?? args.epicKey;
      const issueNumber =
        key === undefined ? undefined : parseEpicIssueKey(key);
      if (
        (epicId === undefined) === (key === undefined) ||
        (key !== undefined && issueNumber === undefined) ||
        (epicId !== undefined && boardId === undefined)
      ) {
        return errorResult(
          "Pass boardId and epicId, or a valid epicKey (e.g. EP-8), or an epic link.",
        );
      }
      let legacy:
        Awaited<ReturnType<JanosikClient["getBoardWithSeq"]>> | undefined;
      if (issueNumber !== undefined) {
        if (boardId !== undefined) {
          const summary = await client.getBoardSummaryOrLegacy(boardId);
          legacy = summary ? undefined : await client.getBoardWithSeq(boardId);
          const epics = summary?.epics ?? legacy?.board.epics ?? [];
          epicId = epics.find((epic) => epic.issueNumber === issueNumber)?.id;
        } else {
          const { referenceMatches } = await client.searchWorkspaceReferences(
            formatEpicIssueKey(issueNumber)!,
          );
          const matches = (referenceMatches ?? []).filter(
            (reference) =>
              reference.kind === "epic" &&
              reference.issueNumber === issueNumber,
          );
          if (matches.length > 1) {
            const choices = matches.slice(0, 20).map((match) => ({
              ...match,
              epicPath: epicPath(
                output.appBase,
                match.boardId,
                match.id,
                formatEpicIssueKey(issueNumber),
              ),
            }));
            return errorResult(
              "This epic key exists on several accessible boards. Pass boardId or use a direct link.\n" +
                choices
                  .map(
                    (match) =>
                      `- ${match.boardTitle} · ${match.title} — ${match.epicPath}`,
                  )
                  .join("\n"),
              {
                ok: false,
                code: "ambiguous_epic_key",
                retryable: false,
                matches: choices,
                truncated: choices.length < matches.length,
              },
            );
          }
          boardId = matches[0]?.boardId;
          epicId = matches[0]?.id;
        }
      }
      if (!boardId || !epicId) return missingEpic();

      let value;
      if (!legacy) {
        try {
          value = await client.getBoardEpicDetail(boardId, epicId);
        } catch (error) {
          if (isMissingReadRoute(error)) {
            legacy = await client.getBoardWithSeq(boardId);
          } else if (error instanceof ApiError && error.status === 404) {
            return missingEpic();
          } else {
            throw error;
          }
        }
      }
      if (legacy) {
        const epic = legacy.board.epics?.find((entry) => entry.id === epicId);
        if (!epic) return missingEpic();
        value = {
          epic,
          progress: boardEpicProgress(legacy.board).get(epicId) ?? {
            total: 0,
            done: 0,
            open: 0,
          },
          seq: legacy.seq,
        };
      }
      if (!value) return missingEpic();
      const { epic, progress, seq } = value;
      const issueKey =
        epic.issueNumber === undefined
          ? undefined
          : formatEpicIssueKey(epic.issueNumber);
      const path = epicPath(output.appBase, boardId, epic.id, issueKey);
      return respondDocument(
        output,
        args,
        {
          boardId,
          epic,
          progress,
          seq,
          epicPath: path,
          ...("aggregateRevision" in value
            ? { aggregateRevision: value.aggregateRevision }
            : {}),
          ...(issueKey !== undefined ? { issueKey } : {}),
        },
        () =>
          [
            `# ${issueKey ? `${issueKey} · ` : ""}${epic.title}`,
            `- status: ${epic.status} · done: ${progress.done}/${progress.total}`,
            `- id: \`${epic.id}\` · board: \`${boardId}\` · version: ${seq}`,
            `- app path: ${path}`,
            ...(epic.description ? ["", epic.description] : []),
          ].join("\n"),
      );
    },
  );

  defineTool(
    server,
    "janosik_create_epic",
    {
      title: "Create an epic",
      description:
        "Create a board-scoped epic and return its id. Assign cards with janosik_create_card or janosik_update_card.",
      inputSchema: {
        boardId: boardIdSchema,
        epicId: idSchema
          .optional()
          .describe("Client id for the new epic. Reuse it on retry."),
        title: titleSchema.describe("Epic title."),
        description: descriptionSchema
          .optional()
          .describe("Epic description (markdown)."),
        ownerId: idSchema
          .optional()
          .describe("User id of an accepted board member."),
        startDate: dateSchema
          .optional()
          .describe("Start date, ISO-8601 or Unix milliseconds."),
        dueDate: dateSchema
          .optional()
          .describe("Due date, ISO-8601 or Unix milliseconds."),
        commandId: commandIdSchema.optional(),
        expectedVersion: expectedVersionSchema,
        response_format: responseFormatSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      epicId,
      title,
      description,
      ownerId,
      startDate,
      dueDate,
      commandId,
      expectedVersion,
      response_format,
    }) => {
      const id =
        epicId ?? (commandId ? stableId(`epic:${commandId}`) : newId());
      const response = await client.command(
        boardId,
        {
          type: "ADD_EPIC",
          epic: {
            id,
            title,
            color: "rose",
            status: "active",
            // The reducer supplies the actual position and command timestamps.
            position: 0,
            createdAt: 0,
            updatedAt: 0,
            ...(description !== undefined ? { description } : {}),
            ...(ownerId !== undefined ? { ownerId } : {}),
            ...(startDate !== undefined ? { startDate: date(startDate) } : {}),
            ...(dueDate !== undefined ? { dueDate: date(dueDate) } : {}),
          },
        },
        {
          ifMatch: expectedVersion,
          commandId:
            commandId ??
            (epicId ? stableCommandId(epicId, "create-epic") : undefined),
        },
      );
      const issueNumber = response.epicIssueNumbers?.[id];
      const issueKey =
        issueNumber === undefined ? undefined : formatEpicIssueKey(issueNumber);
      return respond(
        response_format,
        {
          resourceId: id,
          ...(issueKey !== undefined ? { issueKey } : {}),
          ...commandFields(response),
        },
        `Created epic "${title}" — \`${id}\`${issueKey === undefined ? "" : ` (${issueKey})`}.`,
      );
    },
  );

  defineTool(
    server,
    "janosik_update_epic",
    {
      title: "Update an epic",
      description:
        "Edit an epic, complete it or reopen it. Completion leaves its cards in their current columns.",
      inputSchema: {
        boardId: boardIdSchema,
        epicId: idSchema.describe("Epic id from janosik_get_board."),
        title: titleSchema.optional().describe("New epic title."),
        description: descriptionSchema
          .nullable()
          .optional()
          .describe("New description. Null clears it."),
        ownerId: idSchema
          .nullable()
          .optional()
          .describe("Accepted board member user id. Null clears it."),
        startDate: dateSchema
          .nullable()
          .optional()
          .describe(
            "Start date, ISO-8601 or Unix milliseconds. Null clears it.",
          ),
        dueDate: dateSchema
          .nullable()
          .optional()
          .describe("Due date, ISO-8601 or Unix milliseconds. Null clears it."),
        status: z
          .enum(EPIC_STATUSES)
          .optional()
          .describe("Completed to finish the epic, active to reopen it."),
        expectedVersion: expectedVersionSchema,
      },
      annotations: WRITE,
    },
    async ({
      boardId,
      epicId,
      expectedVersion,
      status,
      startDate,
      dueDate,
      ...fields
    }) => {
      const patch = {
        ...fields,
        ...(startDate !== undefined
          ? { startDate: startDate === null ? null : date(startDate) }
          : {}),
        ...(dueDate !== undefined
          ? { dueDate: dueDate === null ? null : date(dueDate) }
          : {}),
      };
      const items: BatchCommandItem[] = [];
      if (Object.values(patch).some((value) => value !== undefined)) {
        items.push({ action: { type: "UPDATE_EPIC", epicId, ...patch } });
      }
      if (status !== undefined) {
        items.push({ action: { type: "SET_EPIC_STATUS", epicId, status } });
      }
      if (items.length === 0)
        return errorResult("Supply at least one epic field to update.");
      items[0].ifMatch = expectedVersion;
      const result = await client.commandBatch(boardId, items);
      if (
        result.results.every(
          ({ versions }) => Object.keys(versions).length === 0,
        )
      ) {
        throw new NoChangeError("UPDATE_EPIC");
      }
      return textOnly(`Updated epic ${epicId}.`, batchCommandFields(result));
    },
  );

  defineTool(
    server,
    "janosik_delete_epic",
    {
      title: "Delete an epic",
      description:
        "Soft-delete an epic and keep its cards in their columns. Requires an admin-scoped token and follows the board's destructive policy.",
      inputSchema: {
        boardId: boardIdSchema,
        epicId: idSchema.describe("Epic id from janosik_get_board."),
        commandId: commandIdSchema.optional(),
        expectedVersion: expectedVersionSchema,
        approvalId: approvalIdSchema,
      },
      annotations: DESTRUCTIVE,
    },
    async ({ boardId, epicId, commandId, expectedVersion, approvalId }) => {
      const response = await client.command(
        boardId,
        { type: "DELETE_EPIC", epicId },
        { ifMatch: expectedVersion, commandId, approvalId },
      );
      return textOnly(
        `Deleted epic ${epicId}. Its cards remain on the board.`,
        commandFields(response),
      );
    },
  );
}
