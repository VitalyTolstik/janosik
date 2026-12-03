import { randomUUID } from "node:crypto";

import { test, expect } from "@/fixtures/board.js";
import { createAgentSession } from "@/helpers/agents.js";
import { appUrl } from "@/helpers/urls.js";

/**
 * RP-06: the global agents surface lives in the shared right panel. A session
 * opens the agent card, a recent run opens the run history, and Back walks the
 * stack back to the session; the same deep link works at 390 px.
 */
test.describe.configure({ timeout: 120_000 });

function addCardCommand(boardId: string, columnId: string, title: string) {
  return {
    commandId: randomUUID(),
    action: {
      type: "ADD_CARD",
      boardId,
      columnId,
      newCardId: randomUUID(),
      title,
      at: Date.now(),
    },
  };
}

test("stacks session -> agent -> run and keeps the panel usable at 390", async ({
  board,
  page,
  playwright,
  testIp,
}) => {
  const todo = await board.column("Todo");
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "Panel agent",
    sessionName: "Panel session",
    clientName: "OpenCode",
    model: "deepseek-v4.1-flash",
    currentCardId: await board.card(todo, "Panel context card"),
  });
  try {
    const batch = await agent.api.post(
      `/api/v1/boards/${board.id}/commands/batch`,
      {
        data: {
          commands: [
            addCardCommand(board.id, todo, "Agent batch one"),
            addCardCommand(board.id, todo, "Agent batch two"),
          ],
        },
      },
    );
    expect(batch.status(), await batch.text()).toBe(200);
    const run = (await batch.json()) as { runId: string };

    await board.open(page);
    await page.getByTestId("agent-control-trigger").click();
    await page.getByTestId("agent-control-all-agents").click();
    const panel = page.getByRole("complementary", { name: "All agents" });
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("agents-panel-api-keys")).toBeVisible();
    await page.getByTestId("agents-section-sessions").click();
    const row = page.getByTestId(`agent-session-row-${agent.session.id}`);
    await expect(row).toBeVisible();
    // The 464–568px panel must use the stacked session row, not a table that
    // silently clips the lifecycle status.
    const rowGeometry = await row.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(rowGeometry.scrollWidth).toBeLessThanOrEqual(
      rowGeometry.clientWidth + 1,
    );
    await expect(row.getByTestId("agent-status-active")).toBeVisible();
    await row.click();

    const agentLink = page.getByTestId("agents-session-open-agent");
    await expect(agentLink).toHaveText("Panel agent");
    const agentHref = await agentLink.getAttribute("href");
    expect(agentHref).toContain(`/agents/`);
    expect(agentHref).toContain(`board=${board.id}`);
    await agentLink.click();

    await expect(page.getByTestId("agent-detail-page")).toBeVisible();
    await expect(page.getByTestId("agent-detail-name")).toHaveText(
      "Panel agent",
    );
    await expect(page.getByTestId("agent-detail-info")).toContainText(
      board.title,
    );
    await expect(
      page
        .getByTestId("agent-detail-info")
        .getByRole("link", { name: board.title }),
    ).toHaveAttribute("href", new RegExp(`/board/${board.id}\\?agents=live$`));
    const runRow = page.getByTestId(`agent-detail-run-${run.runId}`);
    await expect(runRow).toBeVisible();
    await expect(runRow).toContainText("added 2 cards");
    expect(await runRow.getAttribute("href")).toContain(
      `board=${board.id}&run=${run.runId}`,
    );

    await runRow.click();
    await expect(page.getByTestId("agent-run-detail")).toBeVisible();

    await page
      .getByRole("button", { name: "Back", exact: true })
      .first()
      .click();
    await expect(page.getByTestId("agent-detail-page")).toBeVisible();
    await expect(runRow).toBeVisible();

    await page
      .getByRole("button", { name: "Back", exact: true })
      .first()
      .click();
    await expect(page.getByTestId("agents-session-detail-hint")).toBeVisible();

    // Deep link: the same agent card survives a reload at the mobile width.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(new URL(agentHref!, appUrl).href);
    await expect(page.getByTestId("agent-detail-page")).toBeVisible();
    await expect(page.getByTestId("agent-detail-name")).toHaveText(
      "Panel agent",
    );
    await expect(
      page.getByTestId(`agent-detail-run-${run.runId}`),
    ).toBeVisible();
    await page.getByTestId("agent-detail-pause").click();
    await expect(page.getByTestId("agent-detail-pause-dialog")).toBeVisible();
    await page.getByTestId("agent-detail-pause-cancel").click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  } finally {
    await agent.dispose();
  }
});

test("keeps the Russian session row inside the 464–568 panel", async ({
  board,
  page,
  playwright,
  testIp,
}) => {
  const agent = await createAgentSession(playwright, board, testIp, {
    tokenName: "RU panel agent",
    sessionName: "RU panel session",
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await board.open(page);
    await page.evaluate(() => {
      localStorage.setItem("janosik-lang", "ru");
    });
    await page.goto(
      new URL(`agents?section=sessions&board=${board.id}`, appUrl).href,
    );
    const row = page.getByTestId(`agent-session-row-${agent.session.id}`);
    await expect(row).toBeVisible();
    const geometry = await row.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
    await expect(
      row.locator('[data-testid^="agent-status-"]').first(),
    ).toBeVisible();
  } finally {
    await agent.dispose();
  }
});
