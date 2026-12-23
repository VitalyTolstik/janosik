/** Manual benchmark fixture. Only the isolated profile receives the calls. */
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type Fixture = { url: string; boardId: string; tokens: [string, string] };

async function fixture(): Promise<Fixture> {
  const input = createInterface({ input: process.stdin, terminal: false });
  for await (const line of input) {
    return JSON.parse(line) as Fixture;
  }
  throw new Error("Missing isolated profile");
}

async function timedClient(
  setup: Fixture,
  index: number,
  start: Promise<void>,
) {
  const token = setup.tokens[index];
  assert(/^jnk_[A-Za-z0-9_-]{43}$/.test(token));
  const client = new Client({
    name: "desktop-benchmark-" + index,
    version: "1.0.0",
  });
  const transport = new StreamableHTTPClientTransport(new URL(setup.url), {
    requestInit: {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
    },
  });
  const samples: number[] = [];
  await client.connect(transport);
  try {
    await start;
    for (let move = 0; move < 100; move++) {
      const now = performance.now();
      const result = await client.callTool(
        {
          name: "janosik_move_card",
          arguments: {
            boardId: setup.boardId,
            cardId: "bench-card-" + index,
            toColumnId: "bench-col-" + (move % 2 === 0 ? index + 2 : index),
            position: 0,
          },
        },
        undefined,
        { timeout: 5000 },
      );
      samples.push(performance.now() - now);
      assert(result.isError !== true && result.structuredContent?.ok === true);
    }
    await transport.terminateSession();
    return samples;
  } finally {
    await client.close();
  }
}

async function run() {
  const setup = await fixture();
  assert(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(setup.url));
  const start = new Promise<void>((ready) => setTimeout(ready, 120));
  const samples = (
    await Promise.all([
      timedClient(setup, 0, start),
      timedClient(setup, 1, start),
    ])
  )
    .flat()
    .sort((a, b) => a - b);
  const p = (fraction: number) =>
    Number(samples[Math.ceil(fraction * samples.length) - 1].toFixed(2));
  process.stdout.write(
    JSON.stringify({
      kind: "mcp-move",
      unit: "ms",
      count: samples.length,
      p50: p(0.5),
      p95: p(0.95),
      max: p(1),
    }) + "\n",
  );
}
try {
  await run();
} catch {
  process.stderr.write("The isolated MCP benchmark did not complete.\n");
  process.exitCode = 1;
}
