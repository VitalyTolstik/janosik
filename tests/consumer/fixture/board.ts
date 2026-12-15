import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { hash } from "argon2";

function command<Action extends Record<string, unknown>>(
  action: Action,
  boardId: string,
) {
  return {
    commandId: randomUUID(),
    action: { ...action, boardId, at: Date.now() },
  };
}

async function post(url: string, body: unknown, token?: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data: unknown = await response.json();
  assert.ok(data && typeof data === "object" && !Array.isArray(data));
  return { status: response.status, body: data as Record<string, unknown> };
}

export async function login(db: PrismaClient, base: string) {
  const email = randomUUID() + "@example.com";
  const password = randomUUID();
  const user = await db.user.create({
    data: {
      email,
      passwordHash: await hash(password),
      emailVerifiedAt: new Date(),
    },
  });
  const result = await post(base + "/auth/login", { email, password });
  assert.equal(result.status, 200);
  assert.ok(
    typeof result.body.accessToken === "string" &&
      result.body.accessToken.length > 0,
  );
  return { id: user.id, token: result.body.accessToken };
}

export async function setupBoard(base: string, token: string) {
  const created = await post(base + "/boards", { title: "Test board" }, token);
  assert.equal(created.status, 201);
  const boardId = created.body.id;
  assert.ok(typeof boardId === "string" && boardId.length > 0);
  const url = base + "/boards/" + boardId;
  const send = (payload: unknown, actor = token) =>
    post(url + "/commands", payload, actor);
  const batch = (commands: ReturnType<typeof command>[]) =>
    post(url + "/commands/batch", { commands }, token);
  const column = () =>
    command(
      { type: "ADD_COLUMN", newColumnId: randomUUID(), title: "List" },
      boardId,
    );
  const initial = column();
  const added = await send(initial);
  assert.equal(added.status, 200);
  const since = added.body.seq;
  assert.ok(typeof since === "number" && Number.isSafeInteger(since));
  const card = (title: string) =>
    command(
      {
        type: "ADD_CARD",
        newCardId: randomUUID(),
        columnId: initial.action.newColumnId,
        title,
      },
      boardId,
    );
  return { boardId, url, token, send, batch, card, column, since };
}

/** Stop at a committed fence command instead of relying on a delay to detect stray events. */
export async function watch(
  board: Awaited<ReturnType<typeof setupBoard>>,
  fence: string,
  signal: AbortSignal,
) {
  const response = await fetch(
    `${board.url}/events?since=${board.since}&presence=0`,
    {
      headers: { Authorization: "Bearer " + board.token },
      signal,
    },
  );
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const body = response.body;
  return async () => {
    const ids: string[] = [];
    const decoder = new TextDecoder();
    let remaining = "";
    for await (const chunk of body) {
      const lines = (remaining + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      remaining = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5));
        if (event.type !== "command") continue;
        if (event.commandId === fence) return ids;
        ids.push(event.commandId);
      }
    }
    throw new Error("Event stream ended before the fence command");
  };
}
