import { randomUUID, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
const [port, dir, agentCount, boardCount, cardCount] = process.argv.slice(2);
if (
  !/^\d+$/.test(port) ||
  ![agentCount, boardCount, cardCount].every(
    (n) => /^\d+$/.test(n) && Number(n) > 0,
  )
)
  throw new Error(
    "Provide port, private directory, agent count, board count, cards per board.",
  );
const origin = "http://127.0.0.1:" + port + "/api/v1";
async function post(path, body, key) {
  const r = await fetch(origin + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: "Bearer " + key } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok)
    throw Error("Fixture request " + path + " returned HTTP " + r.status);
  return r.json();
}
const { accessToken } = await post("/auth/register", {
  email: "capacity-" + randomUUID() + "@example.test",
  password: randomBytes(24).toString("hex"),
});
const token = async (name, scopePreset) =>
  (await post("/users/me/tokens", { name, scopePreset }, accessToken)).token;
const owner = await token("Performance fixture", "admin");
const boards = [];
for (let i = 0; i < Number(boardCount); i++) {
  // One validated import per board. Avoid including thousands of setup
  // commands in the history that later reads are meant to measure.
  const at = Date.now();
  const ids = Array.from({ length: Number(cardCount) }, () => randomUUID());
  const cards = Object.fromEntries(
    ids.map((id, j) => [
      id,
      {
        id,
        title: "Review item " + j,
        labelIds: [],
        createdAt: at,
        updatedAt: at,
      },
    ]),
  );
  const [board] = await post(
    "/boards/import",
    {
      app: "janosik",
      schemaVersion: 1,
      exportedAt: at,
      boards: [
        {
          id: randomUUID(),
          title: "Load fixture " + i,
          createdAt: at,
          updatedAt: at,
          labels: [],
          cards,
          columns: [
            {
              id: randomUUID(),
              title: "In progress",
              cardIds: ids,
              createdAt: at,
            },
            { id: randomUUID(), title: "Done", cardIds: [], createdAt: at },
          ],
        },
      ],
    },
    owner,
  );
  if (!board?.id || board.columns[0].cardIds.length !== ids.length)
    throw Error("Incomplete board fixture");
  boards.push(board.id);
}
const keys = [];
for (let i = 0; i < Number(agentCount); i++) {
  keys.push(await token("Worker " + i, "reviewer"));
}
if (new Set(keys).size !== keys.length || keys.some((k) => !k))
  throw Error("Missing unique PATs");
for (const [name, value] of Object.entries({
  boards: boards.join(","),
  tokens: keys.join("\n"),
  owner,
})) {
  await writeFile(dir + "/" + name, value, { mode: 0o600, flag: "wx" });
}
console.log(
  "Seeded " +
    boards.length +
    " boards, " +
    cardCount +
    " cards each and " +
    keys.length +
    " separate test keys.",
);
