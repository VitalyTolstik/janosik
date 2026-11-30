import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "@/fixtures/board.js";
import { cardTitle, columnSection, undo } from "@/helpers/history.js";
import { dragCard } from "@/helpers/workflow.js";

test.describe.configure({ timeout: 60_000 });

function cardBlockedBadge(page: Page, title: string) {
  return page
    .locator("article")
    .filter({ has: cardTitle(page, title) })
    .getByTestId("card-blocked-badge");
}

/** Optional screenshot capture for the JC-016 evidence folder. */
async function evidence(page: Page, name: string): Promise<void> {
  const dir = process.env.E2E_EVIDENCE_DIR;
  if (!dir) return;
  await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test("a Done blocker clears the badge in every tab, and undo restores it", async ({
  page,
  context,
  board,
}) => {
  const todo = await board.column("Todo");
  await board.column("Doing");
  const done = await board.column("Done");
  const blocker = await board.card(todo, "Blocker card");
  const blocked = await board.card(todo, "Blocked card");
  await board.command({
    type: "ADD_CARD_LINK",
    cardId: blocker,
    linkId: randomUUID(),
    targetCardId: blocked,
    linkType: "blocks",
  });

  await board.open(page);
  await expect(cardBlockedBadge(page, "Blocked card")).toBeVisible();
  await evidence(page, "01-blocked-badge");

  // A second tab moves the source through the real drag stream. The first
  // tab learns it from the command SSE and re-reads the summary facts.
  const second = await context.newPage();
  // Same browser context: the second tab reuses the first tab's session.
  await second.goto(page.url());
  await expect(
    second.getByRole("button", { name: "Switch board" }),
  ).toBeVisible();
  await expect(columnSection(second, "Todo")).toBeVisible();
  await dragCard(second, "Todo", "Blocker card", "Done");

  await expect(
    columnSection(second, "Done").getByTestId("card-title"),
  ).toHaveText("Blocker card");
  await expect(cardBlockedBadge(page, "Blocked card")).toHaveCount(0, {
    timeout: 15_000,
  });
  await evidence(page, "02-badge-cleared-second-tab");
  await evidence(second, "02b-second-tab-done");

  // Undo crosses the Done boundary the other way and must reactivate the
  // still-stored link.
  await undo(second);
  await expect(
    columnSection(second, "Todo")
      .getByTestId("card-title")
      .filter({ hasText: "Blocker card" }),
  ).toBeVisible();
  await expect(
    columnSection(second, "Done").getByTestId("card-title"),
  ).toHaveCount(0);
  await expect(cardBlockedBadge(page, "Blocked card")).toBeVisible({
    timeout: 15_000,
  });
  await evidence(page, "03-badge-restored-undo");

  // An MCP/API move is the same command path: no second browser tab needed.
  await board.command({
    type: "MOVE_CARD",
    cardId: blocker,
    fromColumnId: todo,
    fromIndex: 0,
    toColumnId: done,
    toIndex: 0,
  });
  await expect(cardBlockedBadge(page, "Blocked card")).toHaveCount(0, {
    timeout: 15_000,
  });
  await evidence(page, "04-badge-cleared-mcp-move");

  await second.close();
});
