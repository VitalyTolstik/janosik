/**
 * Plan tools (TASK-166.8): preview a multi-step edit as a dry-run, then apply
 * the exact previewed commands atomically.
 *
 * The two tools are deliberately paired: `plan_changes` returns a canonical
 * `planHash` and the normalized plan; `apply_plan` refuses a hash that does
 * not match the submitted commands. An agent must echo both back unchanged.
 * A destructive plan answers `approval_required` until a human approves the
 * same hash; `approvalId` is then passed as `X-Approval-Id`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type {
  PlanApplyResponse,
  PlanCommandRequest,
  PlanPreviewDto,
} from "@janosik/shared";
import type { JanosikClient } from "../client.js";
import { CHARACTER_LIMIT } from "../constants.js";
import {
  batchCommandFields,
  bullets,
  code,
  errorResult,
  fitsResponse,
  respond,
  type ResponseFormat,
  textOnly,
} from "../format.js";
import { findPreview, storePreview } from "../plan-preview.js";
import { documentOutputPathSchema, responseFormatSchema } from "../schemas.js";
import {
  DESTRUCTIVE,
  defineTool,
  documentAnnotations,
  respondDocument,
  type DocumentOutputOptions,
} from "./helpers.js";

/**
 * One plan command. It is the wire `CommandRequest` minus `at`/`boardId`:
 * those are server context and the plan hash deliberately excludes them.
 */
const PLAN_COMMAND_SCHEMA = z
  .object({
    commandId: z
      .string()
      .min(1)
      .max(64)
      .describe(
        "Idempotency key for this exact command. Reuse the value from the preview.",
      ),
    action: z
      .record(z.string(), z.unknown())
      .describe(
        'The BoardAction payload, including "type" (ADD_CARD, UPDATE_CARD, …).',
      ),
    ifMatch: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Expected board seq at this command's point in the plan."),
    ifMatchVersions: z
      .record(z.string(), z.number().int().min(0))
      .optional()
      .describe("Per-entity version preconditions (card:<id>, …)."),
  })
  .describe("One command of the plan.");

function renderPreview(preview: PlanPreviewDto): string {
  return [
    `# Plan preview ${code(preview.boardId)}`,
    `- dry run: **yes** · writes nothing, creates no run`,
    `- commands: ${preview.commandCount} · card creates: ${preview.cardCreates}`,
    `- limits: ${preview.limits.commands} commands · ${preview.limits.cards} card creates`,
    `- planHash: ${code(preview.planHash)}`,
    `- requirement: ${preview.requirement.kind} · scope ${preview.requirement.requiredScope} · risk ${preview.requirement.risk}`,
    `- approval required: **${preview.requirement.requiresApproval ? "yes" : "no"}**`,
    `- can apply: **${preview.canApply ? "yes" : "no"}**`,
    "",
    `## Conflicts (${preview.conflicts.length})`,
    ...bullets(
      preview.conflicts.map(
        (conflict) =>
          `${conflict.index !== undefined ? `#${conflict.index} ` : ""}${conflict.code} — ${conflict.message}`,
      ),
    ),
    "",
    `## Warnings (${preview.warnings.length})`,
    ...bullets(
      preview.warnings.map(
        (warning) =>
          `${warning.index !== undefined ? `#${warning.index} ` : ""}${warning.code} — ${warning.message}`,
      ),
    ),
    "",
    `## Changes (${preview.diff.length})`,
    ...bullets(
      preview.diff.map((change) =>
        change.kind === "update" && change.fields
          ? `${code(change.touch)} — update: ${change.fields.join(", ")}`
          : `${code(change.touch)} — ${change.kind}`,
      ),
    ),
    "",
    "Apply with janosik_apply_plan using plan.commands and planHash from the JSON preview.",
  ].join("\n");
}

const PREVIEW_SECTION = z.enum(["commands", "conflicts", "warnings", "diff"]);
type PreviewSection = z.infer<typeof PREVIEW_SECTION>;

function unknownPreview() {
  return errorResult(
    "This preview is unavailable in the current connection for this board. Run janosik_plan_changes again with the original commands.",
    { ok: false, code: "preview_unavailable", retryable: false },
  );
}

function previewSection(
  preview: PlanPreviewDto,
  previewId: string,
  section: PreviewSection,
  offset: number,
  itemOffset: number | undefined,
  format: ResponseFormat,
) {
  const rows =
    section === "commands" ? (preview.plan.commands ?? []) : preview[section];
  const base = {
    previewId,
    planHash: preview.planHash,
    section,
    offset,
    total: rows.length,
  };
  let limit = Math.min(rows.length - offset, 40);
  if (limit < 0)
    return errorResult("Offset is beyond the end of this preview section.");
  if (itemOffset === undefined) {
    for (;;) {
      const next = offset + limit;
      const items = rows.slice(offset, next);
      const nextOffset = next < rows.length ? next : null;
      const page = { ...base, items, nextOffset };
      const markdown =
        `# Plan preview · ${section}\n\n${JSON.stringify(items, null, 2)}` +
        (nextOffset !== null
          ? `\n\nRead the next page with offset ${nextOffset}.`
          : "");
      if (fitsResponse(page, markdown)) return respond(format, page, markdown);
      if (limit <= 1) break;
      limit = Math.floor(limit / 2);
    }
  }

  const row = rows[offset];
  if (row === undefined)
    return errorResult("There is no preview item at that offset.");
  const json = JSON.stringify(row);
  const from = itemOffset ?? 0;
  if (from >= json.length)
    return errorResult("itemOffset is beyond the end of this item.");
  // A JSON-encoded string can use six characters per UTF-16 code unit.
  const part = json.slice(from, from + Math.floor(CHARACTER_LIMIT / 8));
  const next = from + part.length;
  const nextItemOffset = next < json.length ? next : null;
  const nextOffset =
    nextItemOffset !== null
      ? offset
      : offset + 1 < rows.length
        ? offset + 1
        : null;
  return respond(
    format,
    {
      ...base,
      items: [],
      itemJson: part,
      itemOffset: from,
      nextItemOffset,
      nextOffset,
    },
    `# Plan preview · ${section} item ${offset + 1}\n\n${part}\n\n` +
      (nextItemOffset !== null
        ? `Continue with offset ${offset} and itemOffset ${nextItemOffset}.`
        : nextOffset !== null
          ? `Continue with offset ${nextOffset}.`
          : "End of section."),
  );
}

function renderApplied(result: PlanApplyResponse): string {
  return [
    `# Plan applied`,
    `- planHash: ${code(result.planHash)}`,
    `- run: ${result.runId ? code(result.runId) : "_(no run — browser apply)_"}`,
    `- commands: ${result.results.length}`,
    "",
    ...bullets(
      result.results.map(
        (response, index) => `#${index} — seq ${response.seq}`,
      ),
    ),
  ].join("\n");
}

export function registerPlanTools(
  server: McpServer,
  client: JanosikClient,
  output: DocumentOutputOptions,
) {
  const owner = {};

  defineTool(
    server,
    "janosik_plan_changes",
    {
      title: "Preview a plan (dry run)",
      description:
        "Dry-run a multi-step or bulk edit: validates every command with the same rules as /commands/batch, replays the board reducer in memory and returns the canonical planHash, a before/after diff, warnings and conflicts. Writes nothing and creates no run. Bulk work goes through this pair; 50 card creates = up to 100 commands, the per-plan limit. Include ADD_EPIC before any cards that reference its id. Apply using the exact returned commands and planHash, or pass previewId with planHash when the preview is large. Inspect a retained section using previewId, section and offset. Pass outputPath to save the full JSON when local writes are enabled.",
      inputSchema: {
        boardId: z.string().describe("Board id."),
        commands: z
          .array(PLAN_COMMAND_SCHEMA)
          .min(1)
          .max(1_000)
          .optional()
          .describe("Commands in application order for a new preview."),
        previewId: z
          .string()
          .uuid()
          .optional()
          .describe("Read a section of a retained preview in this connection."),
        section: PREVIEW_SECTION.optional().describe(
          "Section to read when passing previewId.",
        ),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Start offset for that section; use the previous nextOffset.",
          ),
        itemOffset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "For an oversized item, use nextItemOffset from the previous page.",
          ),
        outputPath: documentOutputPathSchema,
        clientRunId: z
          .string()
          .regex(/^[A-Za-z0-9_-]{8,64}$/)
          .optional()
          .describe("Idempotency key for the run created on apply."),
        response_format: responseFormatSchema,
      },
      annotations: documentAnnotations(output),
    },
    async ({
      boardId,
      commands,
      previewId,
      section,
      offset,
      itemOffset,
      outputPath,
      clientRunId,
      response_format,
    }) => {
      if (previewId !== undefined) {
        if (
          commands !== undefined ||
          clientRunId !== undefined ||
          (section === undefined && outputPath === undefined) ||
          (outputPath !== undefined &&
            (section !== undefined ||
              offset !== undefined ||
              itemOffset !== undefined))
        ) {
          return errorResult(
            "Pass previewId with a section or outputPath, or pass commands for a new preview.",
          );
        }
        const stored = findPreview(owner, boardId, previewId);
        if (!stored) return unknownPreview();
        await client.getBoardSummary(boardId, 1);
        if (outputPath !== undefined) {
          return respondDocument(
            output,
            { outputPath, response_format },
            { ...stored.preview },
            () => renderPreview(stored.preview),
          );
        }
        return previewSection(
          stored.preview,
          previewId,
          section!,
          offset ?? 0,
          itemOffset,
          response_format,
        );
      }
      if (
        !commands ||
        section !== undefined ||
        offset !== undefined ||
        itemOffset !== undefined
      ) {
        return errorResult(
          "Pass commands to create a preview, or use previewId to read a retained section.",
        );
      }
      const preview = await client.planChanges(boardId, {
        // The zod record is the wire shape; the server validates the action.
        commands: commands as PlanCommandRequest[],
        ...(clientRunId !== undefined ? { clientRunId } : {}),
      });
      const full = { ...preview };
      if (outputPath !== undefined) {
        return respondDocument(
          output,
          { outputPath, response_format },
          full,
          () => renderPreview(preview),
        );
      }
      const markdown = renderPreview(preview);
      if (fitsResponse(full, markdown))
        return respond(response_format, full, markdown);

      const id = storePreview(owner, preview, clientRunId);
      if (id === undefined) {
        return errorResult(
          "Preview exceeds retention capacity. Use outputPath when filesystem output is available or split the plan.",
        );
      }
      const { plan: _plan, diff, warnings, conflicts, ...summary } = preview;
      return respond(
        response_format,
        {
          ...summary,
          previewId: id,
          ...(clientRunId !== undefined ? { clientRunId } : {}),
          truncated: true,
          sections: {
            commands: preview.commandCount,
            diff: diff.length,
            conflicts: conflicts.length,
            warnings: warnings.length,
          },
        },
        [
          `# Plan preview ${code(boardId)}`,
          `- planHash: ${code(preview.planHash)}`,
          `- can apply: **${preview.canApply ? "yes" : "no"}** · approval required: **${preview.requirement.requiresApproval ? "yes" : "no"}**`,
          `- previewId: ${code(id)} · commands: ${preview.commandCount} · changes: ${diff.length} · conflicts: ${conflicts.length} · warnings: ${warnings.length}`,
          "",
          "Inspect any section with janosik_plan_changes using this previewId in the same MCP connection. Pass previewId and planHash to janosik_apply_plan to apply the exact previewed commands.",
        ].join("\n"),
      );
    },
  );

  defineTool(
    server,
    "janosik_apply_plan",
    {
      title: "Apply a previewed plan",
      description:
        "Apply exactly plan.commands and planHash from janosik_plan_changes, or pass its previewId and planHash in the same connection. Applies atomically in one board transaction. A changed plan gets 409 approval_mismatch; a destructive plan without approval gets 409 approval_required with an approvalId — wait for a human, then repeat the identical call with that approvalId. The result includes the highest command sequence and the run id. A human can inspect or revert the run.",
      inputSchema: {
        boardId: z.string().describe("Board id."),
        planHash: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .describe("planHash from janosik_plan_changes."),
        commands: z
          .array(PLAN_COMMAND_SCHEMA)
          .min(1)
          .max(1_000)
          .optional()
          .describe(
            "The preview's plan.commands array, unchanged. Omit when using previewId.",
          ),
        previewId: z
          .string()
          .uuid()
          .optional()
          .describe(
            "Apply the exact retained preview instead of resending commands.",
          ),
        approvalId: z
          .string()
          .optional()
          .describe(
            "Approved request id; sent as X-Approval-Id. Required when the board policy requires human approval.",
          ),
        clientRunId: z
          .string()
          .regex(/^[A-Za-z0-9_-]{8,64}$/)
          .optional()
          .describe("The same run idempotency key used in the preview."),
      },
      // A plan may contain destructive commands; the approval gate is still
      // the authority, but clients must not treat this call as reversible.
      annotations: DESTRUCTIVE,
    },
    async ({
      boardId,
      planHash,
      commands,
      previewId,
      approvalId,
      clientRunId,
    }) => {
      if ((commands === undefined) === (previewId === undefined)) {
        return errorResult("Pass either the preview commands or previewId.");
      }
      let planCommands = commands as PlanCommandRequest[] | undefined;
      let runId = clientRunId;
      if (previewId !== undefined) {
        const stored = findPreview(owner, boardId, previewId);
        if (!stored) return unknownPreview();
        if (stored.preview.planHash !== planHash.toLowerCase()) {
          return errorResult(
            "The planHash does not match the retained preview.",
            {
              ok: false,
              code: "approval_mismatch",
              retryable: false,
            },
          );
        }
        if (clientRunId !== undefined && clientRunId !== stored.clientRunId) {
          return errorResult(
            "Use the clientRunId from the preview, or omit it.",
          );
        }
        planCommands = stored.preview.plan.commands;
        runId = stored.clientRunId;
      }
      if (!planCommands?.length)
        return errorResult("The preview has no commands to apply.");
      const result = await client.applyPlan(
        boardId,
        {
          planHash,
          commands: planCommands,
          ...(runId !== undefined ? { clientRunId: runId } : {}),
        },
        approvalId,
      );
      return textOnly(renderApplied(result), {
        ...batchCommandFields(result),
        planHash: result.planHash,
        commandCount: result.results.length,
        results: result.results,
      });
    },
  );
}
