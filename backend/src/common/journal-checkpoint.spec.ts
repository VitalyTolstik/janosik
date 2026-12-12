import { projectHistory } from "./journal-checkpoint";
import { entityRef } from "./journal-entities";

const base = {
  time: 1,
  id: "1:2:3",
  source: "mcp",
  level: "warn",
  event: "tool.get_board",
};
it.each(["invalid_cursor", "unknown_tool", "validation_failed"])(
  "keeps a failed %s out of successful attempts",
  (code) => {
    expect(projectHistory({ ...base, code }).outcome).toBe("failed");
  },
);
it("distinguishes confirmed, partial, missing and disconnected results", () => {
  expect(
    projectHistory({ ...base, code: "tool_completed", level: "info" }).outcome,
  ).toBe("accepted");
  expect(
    projectHistory({ ...base, code: "job_partial_failure", source: "api" })
      .outcome,
  ).toBe("failed");
  expect(
    projectHistory({ ...base, disconnected: true, status: 200 }).outcome,
  ).toBe("unknown");
  expect(projectHistory({ ...base, source: "proxy" }).request).toBe("");
});
it.each(["trace.123", "a".repeat(32)])(
  "resolves parent %s without passing private IDs through",
  (id) => {
    expect(entityRef("request", id)).toBe(id);
    expect(entityRef("user", id)).toMatch(/^ref_/);
    expect(entityRef("request", "jnk_private")).toMatch(/^ref_/);
  },
);

it("links a verified MCP command by its existing digest, without treating raw IDs as references", () => {
  const digest = entityRef("command", "retry-123");
  const success = {
    ...base,
    event: "upstream_response",
    level: "info",
    status: 200,
    commandId: digest,
  };
  expect(projectHistory(success).links).toContainEqual(
    expect.objectContaining({ kind: "command", ref: digest }),
  );
  expect(entityRef("command", digest)).not.toBe(digest);
  for (const patch of [
    { source: "browser" },
    { level: "warn" },
    { status: 409 },
    { disconnected: true },
    { commandId: "cmd:wrong" },
    { commandId: "retry-123" },
  ]) {
    expect(
      projectHistory({ ...success, ...patch }).links.some(
        (l) => l.kind === "command",
      ),
    ).toBe(false);
  }
});

it("keys delayed browser redelivery by incident and source, independently of position and receipt time", () => {
  const incident = {
    ...base,
    source: "browser",
    requestId: "web_004e15ef-117f-415b-b3b3-65dda138b6ad",
    event: "browser.network",
  };
  const first = projectHistory(incident);
  expect(
    projectHistory({ ...incident, id: "19:1:400", time: 400 }).attempt,
  ).toBe(first.attempt);
  for (const patch of [
    { requestId: "web_004e15ef-117f-415b-b3b3-65dda138b6be" },
    { event: "browser.chunk" },
    { source: "mcp" },
    { source: "api" },
    { source: "proxy" },
  ]) {
    expect(projectHistory({ ...incident, ...patch }).attempt).not.toBe(
      first.attempt,
    );
  }
  expect(projectHistory({ ...base, id: "19:1:400" }).attempt).not.toBe(
    projectHistory(base).attempt,
  );
});

it.each(["janosik_duplicate_card", "duplicate_card"])(
  "ignores an unconfirmed %s command, including an old collector record",
  (tool) => {
    const row = {
      ...base,
      tool,
      event: "upstream_response",
      status: 200,
      level: "info",
      commandId: "acebc845-9392-466b-ac7a-dc3ad461d7d2",
    };
    expect(
      projectHistory(row).links.some((link) => link.kind === "command"),
    ).toBe(false);
    expect(
      projectHistory({ ...row, commandConfirmed: true }).links,
    ).toContainEqual(
      expect.objectContaining({ kind: "command", ref: row.commandId }),
    );
  },
);
