import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const {
  LIVE_URL,
  LIVE_PAT,
  LIVE_BOARD: boardId,
  LIVE_COLUMN: columnId,
  LIVE_NEXT: toColumnId,
} = process.env;
const client = new Client({ name: "required-session-smoke", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--import", "tsx", "src/index.ts"],
  env: { JANOSIK_URL: LIVE_URL, JANOSIK_TOKEN: LIVE_PAT },
  stderr: "pipe",
});
await client.connect(transport);

const call = (tool, args = {}) =>
  client.callTool({ name: `janosik_${tool}`, arguments: { boardId, ...args } });
const ok = async (tool, args) => {
  const result = await call(tool, args);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
};

try {
  const cardId = randomUUID();
  const checklistId = randomUUID();
  const itemId = randomUUID();
  const create = { columnId, cardId, title: "Verify the example" };
  assert.equal(
    (await call("create_card", create)).structuredContent.code,
    "agent_session_required",
  );
  const start = {
    name: "Checklist and session smoke",
    idempotencyKey: randomUUID(),
  };
  const { resourceId: sessionId } = await ok("start_session", start);
  assert.equal((await ok("start_session", start)).resourceId, sessionId);
  await ok("create_card", create);
  await ok("heartbeat", {
    sessionId,
    currentCardId: cardId,
    summary: "Verify the workflow gate",
  });
  await ok("add_checklist", {
    cardId,
    checklistId,
    title: "Implementation and verification",
  });

  const retry = {
    cardId,
    checklistId,
    itemId,
    text: "Verify the checklist before moving the card",
  };
  const failed = await call("add_checklist_item", {
    ...retry,
    checklistId: randomUUID(),
    itemId: randomUUID(),
  });
  assert.equal(failed.isError, true);
  const read = () => ok("get_card", { cardId, response_format: "json" });
  assert.deepEqual((await read()).card.checklists[0].items, []);
  await ok("add_checklist_item", retry);
  assert.deepEqual((await read()).card.checklists[0].items, [
    { id: itemId, text: retry.text, done: false },
  ]);

  const blocked = await call("move_card", { cardId, toColumnId });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /requireChecklistsDone/);
  assert.equal((await read()).columnId, columnId);
  await ok("set_checklist_item_done", {
    cardId,
    checklistId,
    itemId,
    done: true,
  });
  await ok("move_card", { cardId, toColumnId });
  assert.equal((await read()).columnId, toColumnId);
  await ok("end_session", {
    sessionId,
    summary: "Checklist and move verified",
  });
  const afterEnd = await call("update_card", {
    cardId,
    title: "No active session",
  });
  assert.equal(afterEnd.structuredContent.code, "agent_session_required");
} finally {
  await client.close();
}
