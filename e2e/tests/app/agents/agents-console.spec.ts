import { randomUUID } from "node:crypto";

import { test, expect } from "@/fixtures/board.js";
import { createAgentSession, readAgentSession } from "@/helpers/agents.js";
import { appUrl } from "@/helpers/urls.js";

/**
 * TASK-166.13: the agents console. The server exposes sessions per board, so
 * the page merges every board, filters client-side and drives the TASK-166.3
 * pause/resume and the board-ADMIN end flow.
 */

async function openAgents(page: import("@playwright/test").Page) {
  await page.goto(new URL("agents", appUrl).href);
  await expect(page.getByTestId("agents-page")).toBeVisible();
  await page.getByTestId("agents-section-sessions").click();
}

test("lists a live session, filters it and opens the detail", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const column = await board.column("Todo");
  const card = await board.card(column, "Fix the queue");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "QA agent",
    sessionName: "Nightly triage",
    currentCardId: card,
  });
  try {
    await board.open(page);
    await page.getByTestId("agent-control-trigger").click();
    await page.getByTestId("agent-control-all-agents").click();
    await expect(page.getByTestId("agents-page")).toBeVisible();
    // `/agents` now opens in the shared panel over the board header.
    const agentsPanel = page.getByRole("complementary", {
      name: "All agents",
    });
    await expect(
      agentsPanel.getByRole("heading", { name: "All agents", exact: true }),
    ).toBeFocused();
    const tabs = agentsPanel.getByRole("tablist", { name: "Agents" });
    await expect(tabs).toBeVisible();
    const tabsBox = await tabs.boundingBox();
    const filters = await agentsPanel
      .getByTestId("agents-filters")
      .boundingBox();
    expect(tabsBox).not.toBeNull();
    expect(filters).not.toBeNull();
    // RP-06: the panel header names the surface, so the section heading is
    // screen-reader-only; the filters start directly below the tabs.
    expect(filters!.y).toBeGreaterThanOrEqual(tabsBox!.y + tabsBox!.height);

    await page.getByTestId("agents-section-sessions").click();
    const row = page.getByTestId(`agent-session-row-${agent.session.id}`);
    await expect(row).toBeVisible();
    await expect(row).toContainText(board.title);
    await expect(row).toContainText("Nightly triage");
    await expect(row).toContainText("Fix the queue");
    await expect(page.getByTestId("agents-session-group-toggle")).toContainText(
      "1 live",
    );

    // Status filter: the active session stays, a completed one would not.
    await page.getByTestId("agents-filter-status").click();
    await page.getByTestId("agents-filter-status-option-active").click();
    await expect(row).toBeVisible();

    // Board filter: the same row under the only board.
    await page.getByTestId("agents-filter-board").click();
    await page.getByTestId(`agents-filter-board-option-${board.id}`).click();
    await expect(row).toBeVisible();

    await row.click();
    await expect(page.getByTestId("agents-session-detail-hint")).toContainText(
      "Agent writes are allowed",
    );
    await expect(page.getByTestId("agents-session-pause")).toBeVisible();
    await expect(page.getByTestId("agents-session-end")).toBeVisible();
    await expect(page.getByTestId("agents-session-open-board")).toBeVisible();
    await expect(page.getByTestId("agents-session-open-board")).toHaveAttribute(
      "href",
      /agents=live$/,
    );
    await page.getByTestId("agents-session-open-board").click();
    await expect(page.getByTestId("agent-control-dialog")).toBeVisible();
    await expect(page.getByTestId("agent-pause-tab")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // TASK-179.4 mockup sync: the global detail keeps the token as plain
    // metadata; Account controls live in the board Live panel.
    await expect(page.getByTestId("agents-session-token-settings")).toHaveCount(
      0,
    );
    await expect(
      page.getByTestId("agents-session-board-chip").locator("svg"),
    ).toHaveCount(0);
  } finally {
    await agent.dispose();
  }
});

test("keeps the shell usable on mobile and restores focus after API keys", async ({
  page,
  board,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await board.open(page);
  await openAgents(page);
  // The panel owns the full width below the board header on mobile.
  const agentsPanel = page.getByRole("complementary", { name: "All agents" });
  const panelBox = await agentsPanel.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(panelBox!.x).toBeGreaterThanOrEqual(0);
  expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(391);
  await expect(page.getByTestId("agents-section-sessions")).toHaveAttribute(
    "aria-current",
    "page",
  );
  const createKey = page.getByRole("button", { name: "Create API key" });
  await createKey.click();
  await expect(page.getByRole("heading", { name: "API keys" })).toBeVisible();
  // RP-08: the account is a routed workspace panel — an aside of its own, not
  // a dialog — so it leaves through its own chrome. Back returns to the
  // agents panel, which remounts and focuses its heading again.
  await page
    .getByTestId("account-workspace-panel")
    .getByRole("button", { name: "Back" })
    .click();
  await expect(
    page
      .getByRole("complementary", { name: "All agents" })
      .getByRole("heading", { name: "All agents", exact: true }),
  ).toBeFocused();
  await page.getByTestId("agents-section-runs").click();
  await expect(page.getByTestId("agents-runs-empty")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("moves focus to Sessions from an empty attention queue", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Queue agent",
    sessionName: "Queue review",
  });
  try {
    await board.open(page);
    await page.getByTestId("agent-control-trigger").click();
    await page.getByTestId("agent-control-all-agents").click();
    const attention = page.getByTestId("agents-section-attention");
    const sessions = page.getByTestId("agents-section-sessions");
    for (const [width, key] of [
      [320, "Enter"],
      [390, "Space"],
    ] as const) {
      await page.setViewportSize({ width, height: 844 });
      await attention.click();
      const action = page
        .getByTestId("agents-attention-clear")
        .getByRole("button");
      await action.press(key);
      await expect(sessions).toHaveAttribute("aria-selected", "true");
      await expect(sessions).toBeFocused();
      await page.screenshot({
        path: test.info().outputPath(`agent-sessions-focus-${width}.png`),
        animations: "disabled",
      });
    }
  } finally {
    await agent.dispose();
  }
});

test("pauses and resumes a session with a reason", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Pausable agent",
    sessionName: "Pausable session",
  });
  try {
    await board.open(page);
    await openAgents(page);
    await page.getByTestId(`agent-session-row-${agent.session.id}`).click();
    await expect(page.getByTestId("agents-session-detail-hint")).toBeVisible();

    await page.getByTestId("agents-session-pause").click();
    await expect(page.getByRole("dialog").last()).toContainText(
      "Pause this session?",
    );
    await page.getByTestId("agent-action-reason").fill("Stop the loop");
    await page.getByTestId("agent-action-confirm").click();
    await expect(page.getByTestId("agent-status-paused").first()).toHaveText(
      "Paused",
    );
    const paused = await readAgentSession(
      board.api,
      board.id,
      agent.session.id,
    );
    expect(paused.paused).toBe(true);
    expect(paused.pausedReason).toBe("Stop the loop");

    // TASK-179.3/179.4: the paused session stays in the Attention live preview
    // with a Paused pill instead of disappearing or reading as Idle.
    await page.goto(new URL("agents", appUrl).href);
    const live = page.getByTestId("agents-live-sessions");
    const previewRow = live.getByTestId(
      `agent-session-row-${agent.session.id}`,
    );
    await expect(previewRow).toBeVisible();
    await expect(previewRow.getByTestId("agent-status-paused")).toHaveText(
      "Paused",
    );
    await expect(previewRow).not.toContainText("Idle");

    await previewRow.click();
    await expect(page.getByTestId("agents-session-detail-hint")).toContainText(
      "Session writes are paused",
    );
    await expect(
      page.getByTestId("agents-session-detail-hint"),
    ).not.toContainText("Idle");
    await expect(page.getByTestId("agents-session-resume")).toBeVisible();
    await page.getByTestId("agents-session-resume").click();
    await page.getByTestId("agent-action-confirm").click();
    await expect(page.getByTestId("agents-session-pause")).toBeVisible();
    const resumed = await readAgentSession(
      board.api,
      board.id,
      agent.session.id,
    );
    expect(resumed.paused).toBe(false);
  } finally {
    await agent.dispose();
  }
});

test("ends a session from the mockup confirmation and hides its controls", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Finishing agent",
    sessionName: "Finishing session",
  });
  try {
    await board.open(page);
    await openAgents(page);
    await page.getByTestId(`agent-session-row-${agent.session.id}`).click();
    await page.getByTestId("agents-session-end").click();
    await expect(page.getByRole("dialog").last()).toContainText(
      "End this session?",
    );
    await page.getByTestId("agent-action-confirm").click();

    // Embedded mode shows the detail instead of the list, so the completed
    // badge lives in the "Details" pane rather than in the hidden row.
    const detail = page.getByRole("complementary", { name: "Details" });
    await expect(detail.getByTestId("agent-status-completed")).toBeVisible();
    await expect(page.getByTestId("agents-session-end")).toHaveCount(0);
    const ended = await readAgentSession(board.api, board.id, agent.session.id);
    expect(ended.status).toBe("completed");
    expect(ended.endedAt).not.toBeNull();
    expect(ended.summary).toBeNull();
  } finally {
    await agent.dispose();
  }
});

test("shows the empty state and then follows a new session over SSE", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  await board.open(page);
  await openAgents(page);
  await expect(page.getByTestId("agents-empty")).toBeVisible();

  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "SSE agent",
    sessionName: "SSE session",
  });
  try {
    // No reload: the `agent.started` frame refreshes the affected board.
    await expect(
      page.getByTestId(`agent-session-row-${agent.session.id}`),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("agents-empty")).not.toBeVisible();
  } finally {
    await agent.dispose();
  }
});

test("surfaces a failed session request and retries it", async ({
  page,
  board,
}) => {
  await board.open(page);
  await page.route("**/api/v1/boards/*/agent-sessions", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ message: "E2E failure" }),
    }),
  );
  await openAgents(page);
  await expect(page.getByTestId("agents-load-error")).toBeVisible();
  await expect(page.getByTestId("agents-load-error")).toContainText(
    "Could not load agent sessions",
  );

  await page.unroute("**/api/v1/boards/*/agent-sessions");
  await page.getByTestId("agents-load-error-retry").click();
  await expect(page.getByTestId("agents-empty")).toBeVisible();
});

test("keeps the /agents/:tokenId deep link and the legacy ?token= filter", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const column = await board.column("Todo");
  const card = await board.card(column, "Legacy deep link card");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Legacy link agent",
    sessionName: "Legacy link session",
    currentCardId: card,
  });
  try {
    const tokens = await board.api.get("/api/v1/users/me/tokens");
    expect(tokens.status()).toBe(200);
    const rows = (await tokens.json()) as Array<{ id: string; name: string }>;
    const tokenId = rows.find((row) => row.name === "Legacy link agent")?.id;
    expect(tokenId).toBeTruthy();

    await board.open(page);
    // The token detail page is a canonical deep link and must not fall into
    // the generic 404 now that /agents owns master-detail.
    await page.goto(new URL(`agents/${tokenId}`, appUrl).href);
    await expect(page.getByTestId("agent-detail-page")).toBeVisible();
    await expect(page.getByTestId("agent-detail-name")).toHaveText(
      "Legacy link agent",
    );
    await expect(page.getByTestId("agent-session-list")).toContainText(
      "Legacy link session",
    );

    // The pre-179 ?token= spelling still filters the sessions list and shows
    // the canonical token label.
    await page.goto(
      new URL(`agents?section=sessions&token=${tokenId}`, appUrl).href,
    );
    await expect(page.getByTestId("agents-page")).toBeVisible();
    await expect(
      page.getByTestId(`agent-session-row-${agent.session.id}`),
    ).toBeVisible();
    await expect(page.getByTestId("agents-filter-token")).toContainText(
      "Legacy link agent",
    );
  } finally {
    await agent.dispose();
  }
});

test("attributes an agent command in Watch with its token and session", async ({
  page,
  board,
  playwright,
  testIp,
}) => {
  const column = await board.column("Todo");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Watch agent",
    sessionName: "Watch session",
  });
  try {
    await agent.command({
      type: "ADD_CARD",
      newCardId: randomUUID(),
      columnId: column,
      title: "Agent card",
    });
    await board.open(page);
    await page
      .getByRole("group", { name: "View", exact: true })
      .getByRole("button", { name: "Watch" })
      .click();

    const entry = page
      .getByTestId("watch-entry")
      .filter({ hasText: "Agent card" });
    await expect(entry).toBeVisible();
    // JC-019: the token name is the author label; the owner stays secondary.
    await expect(entry.getByTestId("watch-entry-actor-name")).toHaveText(
      "Watch agent",
    );
    await expect(entry.getByTestId("watch-entry-actor-owner")).toHaveText(
      board.email,
    );
    await expect(entry.getByTestId("agent-attribution-token")).toBeVisible();
    await expect(
      entry.getByTestId("agent-attribution-session"),
    ).toHaveAttribute("title", `session: ${agent.session.id}`);
    await expect(
      page.getByTestId("watch-agents-list").filter({ hasText: "Watch agent" }),
    ).toBeVisible();
  } finally {
    await agent.dispose();
  }
});
