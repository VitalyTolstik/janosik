/** Manual fixture for a separately started llama.cpp server and an isolated Desktop profile. */
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const title = "Offline check complete";
const note = "Local model completed the checklist.";
let stage = "credentials";

async function stdin() {
  const input = createInterface({ input: process.stdin, terminal: false });
  for await (const line of input) {
    return JSON.parse(line) as {
      url: string;
      token: string;
      cardId: string;
      doneColumn: string;
    };
  }
  throw new Error("Missing test fixture");
}

function local(raw: string, pathname: string): URL {
  const url = new URL(raw);
  assert.equal(url.origin, "http://127.0.0.1:" + url.port);
  assert(
    url.port &&
      url.pathname === pathname &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password,
  );
  return url;
}

async function run() {
  const fixture = await stdin();
  assert(/^jnk_[A-Za-z0-9_-]{43}$/.test(fixture.token));
  const endpoint = local(fixture.url, "/mcp");
  const model = local(
    process.env.JANOSIK_TEST_MODEL ?? "",
    "/v1/chat/completions",
  );
  const client = new Client({
    name: "janosik-local-model-test",
    version: "1.0.0",
  });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: {
      headers: { Authorization: "Bearer " + fixture.token },
      redirect: "error",
    },
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();

    async function use(
      expected: string,
      request: string,
      fields: string[],
      allowed: string[],
      denied = false,
    ) {
      stage = expected;
      const available = allowed.map((name) => {
        const tool = tools.find((entry) => entry.name === "janosik_" + name);
        assert(tool);
        const configured = tool.inputSchema;
        // Reduce the context for the small CPU model. MCP still checks the
        // real tool schema and credentials on every invocation.
        const props = name === expected ? fields : [];
        return {
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: {
              type: "object",
              properties: Object.fromEntries(
                props.map((field) => {
                  const property = configured.properties?.[field];
                  assert(property);
                  return [field, property];
                }),
              ),
              required: props,
              additionalProperties: false,
            },
          },
        };
      });
      const response = await fetch(model, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(90_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "janosik-test",
          temperature: 0,
          stream: false,
          max_tokens: 300,
          tools: available,
          messages: [
            {
              role: "system",
              content:
                "Use exactly one listed function to do the task. Use the supplied IDs and text verbatim. Return the function call.",
            },
            { role: "user", content: request },
          ],
        }),
      });
      assert(response.ok);
      const completion = (await response.json()) as {
        choices?: {
          message?: {
            tool_calls?: { function: { name: string; arguments: string } }[];
          };
        }[];
      };
      const calls = completion.choices?.[0]?.message?.tool_calls ?? [];
      assert.equal(calls.length, 1);
      const [{ function: selected }] = calls;
      assert.equal(selected.name, "janosik_" + expected);
      const args: Record<string, unknown> = JSON.parse(selected.arguments);
      const result = await client.callTool(
        { name: selected.name, arguments: args },
        undefined,
        { timeout: 10_000 },
      );
      assert.equal(result.isError === true, denied);
      assert(result.structuredContent);
      process.stdout.write(
        "Local tool " +
          expected +
          (denied ? " denied as expected\n" : " passed\n"),
      );
      return result.structuredContent;
    }

    const found = await use(
      "list_boards",
      "List the local boards.",
      [],
      ["list_boards", "get_board"],
    );
    assert(
      Array.isArray(found.boards) && typeof found.boards[0]?.id === "string",
    );
    const boardId: string = found.boards[0].id;
    const board = "boardId=" + boardId;
    const card = board + ", cardId=" + fixture.cardId;
    await use(
      "get_card",
      "Read the card details for " + card,
      ["boardId", "cardId"],
      ["get_card", "list_boards"],
    );
    await use(
      "start_session",
      "Start a new work session for " + board,
      ["boardId"],
      ["start_session", "list_agent_sessions"],
    );
    await use(
      "claim_card",
      "Claim the card " + card,
      ["boardId", "cardId"],
      ["claim_card", "get_card"],
    );
    await use(
      "update_card",
      "Update the title of " + card + ' to "' + title + '".',
      ["boardId", "cardId", "title"],
      ["update_card", "get_card"],
    );
    await use(
      "add_comment",
      "Post a comment on cardId=" +
        fixture.cardId +
        ' with text "' +
        note +
        '".',
      ["cardId", "text"],
      ["add_comment", "get_card"],
    );
    const denied = await use(
      "move_card",
      "Move the card " +
        card +
        " to target columnId=" +
        fixture.doneColumn +
        ". Use the toColumnId field.",
      ["boardId", "cardId", "toColumnId"],
      ["move_card"],
      true,
    );
    assert.equal(denied.code, "scope_denied");
    await transport.terminateSession();
  } finally {
    await client.close();
  }
}

try {
  await run();
} catch {
  // Neither bearer keys nor content from the model belongs in a test log.
  process.stderr.write("Local-model fixture failed at " + stage + "\n");
  process.exitCode = 1;
}
