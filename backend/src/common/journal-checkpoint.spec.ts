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
