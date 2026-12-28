import { afterEach, describe, expect, it, vi } from "vitest";

import type { AttentionNotificationDto } from "@janosik/shared";

/**
 * TASK-177.20: one assignment opens its card; a coalesced batch opens the
 * board filtered to the new assignee. The href carries the deploy base once.
 */
describe("attention-nav card.assigned", () => {
  const location = { pathname: "/board/b-1", search: "" };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function nav() {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    return import("./attention-nav");
  }

  const row = (
    data: Record<string, unknown>,
    boardId: string | null = "b-1",
  ): Pick<AttentionNotificationDto, "type" | "boardId" | "data"> => ({
    type: "card.assigned",
    boardId,
    data,
  });

  it("opens the exact card for a single assignment", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        row({ assigneeId: "u-1", cardIds: ["c-1"], cardId: "c-1" }),
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "card",
      path: "/board/b-1?card=c-1",
      href: "/app/board/b-1?card=c-1",
    });
  });

  it("opens the board filtered by assignee for a coalesced batch", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        row({ assigneeId: "u-1", cardIds: ["c-1", "c-2"] }),
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "board",
      path: "/board/b-1?f.assignee=u-1",
      href: "/app/board/b-1?f.assignee=u-1",
    });
  });

  it("has no target without a board or an assignee", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(row({ assigneeId: "u-1" }, null), location, "MEMBER"),
    ).toBeNull();
    expect(
      attentionTarget(row({ cardIds: ["c-1"] }), location, "MEMBER"),
    ).toBeNull();
  });
});

it("links an older due reminder to its card on another board without using deleted targets", async () => {
  const { attentionTarget } = await import("./attention-nav");
  const location = { pathname: "/board/current", search: "" };
  const reminder = {
    type: "card.due" as const,
    boardId: "previous-board",
    cardId: "due-previously",
    data: { dueDate: "2026-04-04", commentId: "unrelated" },
  };
  expect(attentionTarget(reminder, location, "ADMIN")).toMatchObject({
    kind: "card",
    path: "/board/previous-board?card=due-previously",
  });
  expect(
    attentionTarget({ ...reminder, cardState: "deleted" }, location, "ADMIN"),
  ).toBeNull();
});

describe("attention-nav approvals (INBOX-03)", () => {
  const location = { pathname: "/board/b-1", search: "" };
  const approval = (
    boardId: string | null = "b-1",
  ): Pick<AttentionNotificationDto, "type" | "boardId" | "data"> => ({
    type: "approval.requested",
    boardId,
    data: { approvalId: "apr-1" },
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("sends an ADMIN to the exact Agents Attention request", async () => {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    const { attentionTarget } = await import("./attention-nav");
    expect(attentionTarget(approval(), location, "ADMIN")).toEqual({
      kind: "approval",
      path: "/agents?section=attention&board=b-1&approval=apr-1",
      href: "/app/agents?section=attention&board=b-1&approval=apr-1",
    });
  });

  it("sends a non-admin to the board instead of an admin-only queue", async () => {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    const { attentionTarget } = await import("./attention-nav");
    expect(attentionTarget(approval(), location, "MEMBER")).toEqual({
      kind: "board",
      path: "/board/b-1",
      href: "/app/board/b-1",
    });
  });

  it("has no approval target without a board", async () => {
    const { attentionTarget } = await nav();
    expect(attentionTarget(approval(null), location, "ADMIN")).toBeNull();
  });

  it("opens the Agents queue without an approval id", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        { type: "approval.requested", boardId: "b-1", data: {} },
        location,
        "ADMIN",
      ),
    ).toEqual({
      kind: "approval",
      path: "/agents?section=attention&board=b-1",
      href: "/app/agents?section=attention&board=b-1",
    });
  });

  async function nav() {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    return import("./attention-nav");
  }
});

describe("attention-nav card lifecycle (INBOX-11)", () => {
  const location = { pathname: "/board/b-1", search: "" };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function nav() {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    return import("./attention-nav");
  }

  const mention = (patch: Record<string, unknown> = {}) => ({
    type: "comment.mention" as const,
    boardId: "b-1",
    cardId: "c-1",
    data: { cardId: "c-1", commentId: "m-1" },
    ...patch,
  });

  it("never links a deleted card", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(mention({ cardState: "deleted" }), location, "MEMBER"),
    ).toBeNull();
  });

  it("keeps an archived board reachable through the live card deep link", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        mention({ cardState: "live", boardArchived: true }),
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "board",
      path: "/board/b-1?card=c-1&comment=m-1",
      href: "/app/board/b-1?card=c-1&comment=m-1",
    });
  });

  it("keeps the exact comment link for a normal live card", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        mention({ cardState: "live", boardArchived: false }),
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "card",
      path: "/board/b-1?card=c-1&comment=m-1",
      href: "/app/board/b-1?card=c-1&comment=m-1",
    });
  });

  it("keeps the short key and exact comment in the same private link", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        mention({
          cardIssueKey: "JC-007",
          cardState: "live",
          boardArchived: true,
        }),
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "board",
      path: "/board/b-1?cardKey=JC-007&comment=m-1",
      href: "/app/board/b-1?cardKey=JC-007&comment=m-1",
    });
  });

  it("uses the top-level cardId and keeps legacy rows without state navigable", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        {
          type: "comment.mention",
          boardId: "b-1",
          cardId: "c-top",
          data: { commentId: "m-1" },
        },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "card",
      path: "/board/b-1?card=c-top&comment=m-1",
      href: "/app/board/b-1?card=c-top&comment=m-1",
    });
  });

  it("drops a deleted single-card assignment and keeps a batch on the board", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        {
          type: "card.assigned",
          boardId: "b-1",
          cardId: "c-1",
          cardState: "deleted",
          data: { assigneeId: "u-1", cardId: "c-1" },
        },
        location,
        "MEMBER",
      ),
    ).toBeNull();
    expect(
      attentionTarget(
        {
          type: "card.assigned",
          boardId: "b-1",
          cardState: null,
          data: { assigneeId: "u-1", cardIds: ["c-1", "c-2"] },
        },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "board",
      path: "/board/b-1?f.assignee=u-1",
      href: "/app/board/b-1?f.assignee=u-1",
    });
  });

  it("uses the card deep link for an archived single-card assignment", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        {
          type: "card.assigned",
          boardId: "b-1",
          cardId: "c-1",
          cardState: "live",
          boardArchived: true,
          data: { assigneeId: "u-1", cardId: "c-1" },
        },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "board",
      path: "/board/b-1?card=c-1&f.assignee=u-1",
      href: "/app/board/b-1?card=c-1&f.assignee=u-1",
    });
  });

  it("uses the safe archived route for a multi-card archived assignment", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        {
          type: "card.assigned",
          boardId: "b-1",
          cardState: null,
          boardArchived: true,
          data: { assigneeId: "u-1", cardIds: ["c-1", "c-2"] },
        },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "board",
      path: "/board/b-1?archived=1&f.assignee=u-1",
      href: "/app/board/b-1?archived=1&f.assignee=u-1",
    });
  });
});

describe("attention-nav account and card targets (INBOX-03)", () => {
  const location = { pathname: "/board/b-1", search: "" };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function nav() {
    vi.stubEnv("BASE_URL", "/app/");
    vi.resetModules();
    return import("./attention-nav");
  }

  it("opens the exact comment for a mention", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        {
          type: "comment.mention",
          boardId: "b-1",
          data: { cardId: "c-1", commentId: "m-1" },
        },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "card",
      path: "/board/b-1?card=c-1&comment=m-1",
      href: "/app/board/b-1?card=c-1&comment=m-1",
    });
  });

  it("opens a quota warning on its board", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        { type: "quota.exceeded", boardId: "b-1", data: { limit: 2 } },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "board",
      path: "/board/b-1",
      href: "/app/board/b-1",
    });
  });

  it("sends an account-level quota warning to the profile", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        { type: "quota.exceeded", boardId: null, data: { limit: 2 } },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "account",
      path: "/board/b-1?account=profile",
      href: "/app/board/b-1?account=profile",
    });
  });

  it("sends a revoked token to the token section", async () => {
    const { attentionTarget } = await nav();
    expect(
      attentionTarget(
        { type: "token.revoked", boardId: null, data: { tokenId: "t-1" } },
        location,
        "MEMBER",
      ),
    ).toEqual({
      kind: "account",
      path: "/board/b-1?account=tokens",
      href: "/app/board/b-1?account=tokens",
    });
  });
});
