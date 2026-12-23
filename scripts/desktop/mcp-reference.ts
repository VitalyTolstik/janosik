import assert from "node:assert/strict";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_TOOLSETS } from "../../mcp/src/config.js";
import { createServer } from "../../mcp/src/server.js";

export const catalog = new URL(
  "../../src-tauri/src/api/mcp/catalog.json",
  import.meta.url,
);

/** Exercise the HTTP gateway's registration and SDK wire schemas without a listener. */
export async function withReference<T>(
  url: string,
  token: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const server = createServer(
    {
      url,
      token,
      appBase: "",
      allowFs: false,
      fsRoot: null,
      toolsets: new Set([...DEFAULT_TOOLSETS, "account"]),
      readOnly: false,
    },
    { transport: "http" },
  );
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "desktop-reference", version: "1" });
  try {
    await server.connect(remote);
    await client.connect(local);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

export async function listTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      assert(cursor && !cursors.has(cursor), "Invalid tools/list cursor");
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  assert.equal(
    new Set(tools.map((tool) => tool.name)).size,
    tools.length,
    "Duplicate MCP tool",
  );
  return tools;
}
