/** Regenerate deliberately with node --import tsx scripts/desktop/mcp-catalog.ts --write. */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { catalog, listTools, withReference } from "./mcp-reference.js";

// New gateway tools need an explicit Desktop implementation before publication.
const allowed = [
  "list_boards",
  "get_board",
  "get_card",
  "whoami",
  "get_epic",
  "get_workflow",
  "list_labels",
  "list_attachments",
  "list_comments",
  "list_comment_revisions",
  "card_activity",
  "board_activity",
  "search_cards",
  "list_ready_cards",
  "rename_board",
  "archive_board",
  "unarchive_board",
  "create_card",
  "update_card",
  "move_card",
  "duplicate_card",
  "archive_card",
  "unarchive_card",
  "delete_card",
  "set_card_priority",
  "set_card_assignee",
  "set_card_task_spec",
  "set_card_due_date",
  "set_card_cover",
  "create_column",
  "rename_column",
  "move_column",
  "duplicate_column",
  "sort_column",
  "set_column_wip_limit",
  "set_column_accent",
  "clear_column",
  "delete_column",
  "add_checklist",
  "rename_checklist",
  "delete_checklist",
  "add_checklist_item",
  "rename_checklist_item",
  "set_checklist_item_done",
  "delete_checklist_item",
  "create_label",
  "rename_label",
  "set_label_color",
  "delete_label",
  "set_card_label",
  "add_card_link",
  "remove_card_link",
  "create_epic",
  "update_epic",
  "delete_epic",
  "add_comment",
  "delete_comment",
  "delete_attachment",
  "start_session",
  "list_agent_sessions",
  "get_agent_session",
  "heartbeat",
  "reattach_session",
  "end_session",
  "claim_card",
  "release_card",
  "request_approval",
  "list_approvals",
  "get_approval",
  "wait_for_decision",
  "cancel_approval",
  "plan_changes",
  "apply_plan",
  "list_runs",
  "get_run",
  "preview_run_revert",
].map((name) => "janosik_" + name);

function desktopDescription(text: string): string {
  return text
    .replace(
      " If that response also exceeds the budget, use outputPath on a server with file output enabled.",
      "",
    )
    .replace(" Pass outputPath to save large documents.", "")
    .replace(
      " Pass outputPath to save the full JSON when local writes are enabled.",
      "",
    )
    .replace(
      " This tool reads the board aggregate to assemble the card; targeted claim/move/update use the one-card context instead.",
      "",
    )
    .replace(
      "Assignee user id (see janosik_list_members).",
      "Board owner's user id.",
    )
    .replace(
      "Assign a card to a board member, or unassign it. The assignee must be an active member of the board (see janosik_list_members).",
      "Assign a card to the board owner, or unassign it.",
    )
    .replace(
      "Member user id, or null to unassign.",
      "Board owner's user id, or null to unassign.",
    )
    .replace("User id of an accepted board member.", "Board owner's user id.")
    .replace("Accepted board member user id.", "Board owner's user id.");
}

function desktopCatalog(tools: Tool[]): string {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.equal(new Set(allowed).size, allowed.length);
  const projected = allowed.map((name) => {
    const tool = byName.get(name);
    assert(tool, "Missing reference tool " + name);
    assert(!tool.inputSchema.required?.includes("outputPath"), name);
    // allowFs=false keeps optional file output in the gateway's wire schemas.
    // Remove just that option, preserving all other SDK metadata and constraints.
    if (tool.inputSchema.properties)
      delete tool.inputSchema.properties.outputPath;
    return tool;
  });
  const json = JSON.stringify(projected, (key, value: unknown) =>
    key === "description" && typeof value === "string"
      ? desktopDescription(value)
      : value,
  );
  assert.doesNotMatch(
    json,
    /filePath|outputPath|\/members|JANOSIK_MCP_[A-Z_]*FS/,
  );
  for (const [name] of json.matchAll(/janosik_[a-z0-9_]+/g))
    assert(allowed.includes(name), "Unsupported tool reference " + name);
  return json;
}

const args = process.argv.slice(2);
assert(
  args.length === 0 || (args.length === 1 && args[0] === "--write"),
  "Usage: node --import tsx scripts/desktop/mcp-catalog.ts [--write]",
);
const tools = await withReference("http://api.invalid", "jnk_test", listTools);
const expected = desktopCatalog(tools);
if (args.length) {
  await mkdir(new URL("./", catalog), { recursive: true });
  await writeFile(catalog, expected + "\n", "utf8");
} else {
  const saved = await readFile(catalog, "utf8");
  assert(
    saved.trimEnd() === expected,
    "Desktop MCP catalog differs from the HTTP SDK. Review the change and regenerate with --write.",
  );
}
console.log("Desktop MCP catalog verified (%d tools).", allowed.length);
