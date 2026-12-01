import { readBoardWorkflow, workflowDoneColumnIds } from "@janosik/shared";

/**
 * Effective Done columns for a stored board row: the configured ids that
 * still name a live column, or the board's last column when the setting is
 * absent, empty or invalid. Both the read model and the ready/work SQL use
 * this so a `blocks` row from a Done source is inactive everywhere.
 */
export function doneColumnIdsFor(source: {
  workflow: unknown;
  columns: readonly { id: string }[];
}): string[] {
  return workflowDoneColumnIds({
    workflow: readBoardWorkflow(source.workflow),
    columns: source.columns,
  });
}
